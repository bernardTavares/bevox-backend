/**
 * Unit test — the embed access token (`signEmbedAccessToken`,
 * `verifyEmbedAccessToken`).
 *
 * Every token here is made at run time, with obviously fake secrets: no
 * token is written in this file. Forged tokens (another audience, another
 * secret, a bad claim, `alg: none`) are built with `jose` directly.
 */
import { SignJWT, UnsecuredJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEnvCacheForTests } from "@/config/env.js";
import {
  EMBED_AUDIENCE,
  type EmbedAccessClaims,
  signEmbedAccessToken,
  verifyEmbedAccessToken,
} from "@/modules/embed/access-token.js";

const JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const OTHER_SECRET = "test-other-jwt-secret-not-a-real-one-00";
const SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const CLAIMS: EmbedAccessClaims = {
  person_id: "01890000-0000-7000-8000-0000000000b1",
  partner_id: "01890000-0000-7000-8000-0000000000a1",
  organization_id: "01890000-0000-7000-8000-000000000001",
  role: "operator",
  modules: ["diagnostic", "agenda"],
};

const NOW = new Date("2026-01-02T03:04:05.678Z");

function stubEnv(extra: Record<string, string> = {}): void {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost:5432/bevox_test");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("EMBED_JWT_SECRET", JWT_SECRET);
  vi.stubEnv("EMBED_SERVICE_SECRET", SERVICE_SECRET);
  vi.stubEnv("EMBED_ACCESS_TTL_SECONDS", "");
  for (const [key, value] of Object.entries(extra)) vi.stubEnv(key, value);
  __resetEnvCacheForTests();
}

beforeEach(() => stubEnv());

afterEach(() => {
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
});

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

/** A token signed with `jose` directly, for the forged cases. */
async function forge(
  payload: Record<string, unknown>,
  opts: { secret?: string; audience?: string; subject?: string | null } = {},
): Promise<string> {
  const builder = new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setAudience(opts.audience ?? EMBED_AUDIENCE)
    .setIssuedAt(seconds(NOW))
    .setExpirationTime(seconds(NOW) + 900);
  if (opts.subject !== null) builder.setSubject(opts.subject ?? CLAIMS.person_id);
  return builder.sign(new TextEncoder().encode(opts.secret ?? JWT_SECRET));
}

function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    partner_id: CLAIMS.partner_id,
    organization_id: CLAIMS.organization_id,
    role: CLAIMS.role,
    modules: CLAIMS.modules,
    ...over,
  };
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise;
  } catch (err) {
    return err as { code: string; message: string };
  }
  throw new Error("expected a refusal");
}

describe("signEmbedAccessToken / verifyEmbedAccessToken", () => {
  it("returns the same five values after a round trip", async () => {
    const { token } = await signEmbedAccessToken(CLAIMS, NOW);
    const claims = await verifyEmbedAccessToken(token, new Date(NOW.getTime() + 1000));
    expect(claims).toEqual(CLAIMS);
  });

  it("carries the hidden parts, as a flat list of part names, through a round trip", async () => {
    const withHidden: EmbedAccessClaims = {
      ...CLAIMS,
      modules: ["diagnostic", "faq"],
      hidden: ["faq.import", "faq.evaluation"],
    };
    const { token } = await signEmbedAccessToken(withHidden, NOW);
    const body = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as {
      hidden: unknown;
    };
    expect(body.hidden).toEqual(["faq.import", "faq.evaluation"]);
    await expect(verifyEmbedAccessToken(token, NOW)).resolves.toEqual(withHidden);
  });

  it("reads a token signed without `hidden`, and returns no `hidden`", async () => {
    const claims = await verifyEmbedAccessToken(await forge(payload()), NOW);
    expect(claims).not.toHaveProperty("hidden");
  });

  it("puts no name and no e-mail in the token", async () => {
    const { token } = await signEmbedAccessToken({ ...CLAIMS, hidden: [] }, NOW);
    const body = JSON.parse(
      Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "aud",
      "exp",
      "hidden",
      "iat",
      "modules",
      "organization_id",
      "partner_id",
      "role",
      "sub",
    ]);
  });

  it("puts the person in `sub` and the audience in `aud`", async () => {
    const { token } = await signEmbedAccessToken(CLAIMS, NOW);
    const body = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as {
      sub: string;
      aud: string;
      iat: number;
      exp: number;
    };
    expect(body.sub).toBe(CLAIMS.person_id);
    expect(body.aud).toBe(EMBED_AUDIENCE);
    expect(body.iat).toBe(seconds(NOW));
  });

  it("expires EMBED_ACCESS_TTL_SECONDS after now (900 by default)", async () => {
    const { expiresAt } = await signEmbedAccessToken(CLAIMS, NOW);
    expect(expiresAt.getTime()).toBe((seconds(NOW) + 900) * 1000);
  });

  it("follows EMBED_ACCESS_TTL_SECONDS", async () => {
    stubEnv({ EMBED_ACCESS_TTL_SECONDS: "60" });
    const { token, expiresAt } = await signEmbedAccessToken(CLAIMS, NOW);
    expect(expiresAt.getTime()).toBe((seconds(NOW) + 60) * 1000);
    await expect(verifyEmbedAccessToken(token, new Date(NOW.getTime() + 50_000))).resolves.toEqual(
      CLAIMS,
    );
    await expect(
      verifyEmbedAccessToken(token, new Date(NOW.getTime() + 120_000)),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("refuses an expired token", async () => {
    const { token } = await signEmbedAccessToken(CLAIMS, NOW);
    const later = new Date(NOW.getTime() + 3600 * 1000);
    await expect(verifyEmbedAccessToken(token, later)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("refuses a token for another audience signed with the same secret", async () => {
    const token = await forge(payload(), { audience: "bevox-backend-staff" });
    await expect(verifyEmbedAccessToken(token, NOW)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("refuses a token signed with another secret", async () => {
    const token = await forge(payload(), { secret: OTHER_SECRET });
    await expect(verifyEmbedAccessToken(token, NOW)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("accepts a well-formed forged token, so the refusals below are about the claim", async () => {
    await expect(verifyEmbedAccessToken(await forge(payload()), NOW)).resolves.toEqual(CLAIMS);
  });

  it.each([
    ["a role outside the enum", payload({ role: "bevox_admin" })],
    ["no organization_id", payload({ organization_id: undefined })],
    ["an empty organization_id", payload({ organization_id: "" })],
    ["no partner_id", payload({ partner_id: undefined })],
    ["a partner_id that is not a string", payload({ partner_id: 42 })],
    ["modules that is not an array", payload({ modules: "diagnostic" })],
    ["modules with a non-string item", payload({ modules: ["diagnostic", 1] })],
    ["no modules", payload({ modules: undefined })],
    ["hidden that is not an array", payload({ hidden: "faq.import" })],
    ["hidden with a non-string item", payload({ hidden: ["faq.import", 2] })],
  ])("refuses a token with %s", async (_label, claims) => {
    const token = await forge(claims);
    await expect(verifyEmbedAccessToken(token, NOW)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("refuses a token without a subject", async () => {
    const token = await forge(payload(), { subject: null });
    await expect(verifyEmbedAccessToken(token, NOW)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("refuses a token with alg none", async () => {
    const token = new UnsecuredJWT(payload())
      .setSubject(CLAIMS.person_id)
      .setAudience(EMBED_AUDIENCE)
      .setIssuedAt(seconds(NOW))
      .setExpirationTime(seconds(NOW) + 900)
      .encode();
    await expect(verifyEmbedAccessToken(token, NOW)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("refuses text that is not a token", async () => {
    await expect(verifyEmbedAccessToken("not-a-token", NOW)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("gives one fixed refusal that repeats neither the token nor the library's message", async () => {
    const expired = (await signEmbedAccessToken(CLAIMS, NOW)).token;
    const otherSecret = await forge(payload(), { secret: OTHER_SECRET });
    const badRole = await forge(payload({ role: "superuser" }));
    const refusals = [
      await refusal(verifyEmbedAccessToken(expired, new Date(NOW.getTime() + 3600 * 1000))),
      await refusal(verifyEmbedAccessToken(otherSecret, NOW)),
      await refusal(verifyEmbedAccessToken(badRole, NOW)),
      await refusal(verifyEmbedAccessToken("not-a-token", NOW)),
    ];
    for (const err of refusals) {
      expect(err.code).toBe("UNAUTHENTICATED");
      expect(err.message).toBe(refusals[0]!.message);
      expect((err as { details?: unknown }).details).toBeUndefined();
      expect((err as { cause?: unknown }).cause).toBeUndefined();
      for (const token of [expired, otherSecret, badRole]) expect(err.message).not.toContain(token);
      expect(err.message).not.toMatch(/exp|signature|claim/i);
    }
  });

  it("refuses to sign without the secret, as an internal error", async () => {
    stubEnv({ EMBED_JWT_SECRET: "", EMBED_SERVICE_SECRET: "" });
    await expect(signEmbedAccessToken(CLAIMS, NOW)).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("refuses to verify without the secret, as unauthenticated", async () => {
    const { token } = await signEmbedAccessToken(CLAIMS, NOW);
    stubEnv({ EMBED_JWT_SECRET: "", EMBED_SERVICE_SECRET: "" });
    await expect(verifyEmbedAccessToken(token, NOW)).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("uses the clock when no date is given", async () => {
    const { token, expiresAt } = await signEmbedAccessToken(CLAIMS);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 890_000);
    await expect(verifyEmbedAccessToken(token)).resolves.toEqual(CLAIMS);
  });
});
