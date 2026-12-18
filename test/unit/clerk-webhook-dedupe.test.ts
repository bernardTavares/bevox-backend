/**
 * Unit — the Clerk webhook route (`POST /api/v1/webhooks/clerk`,
 * src/modules/auth/routes.ts) drops a repeated delivery by its `svix-id`:
 *
 *  - the first delivery takes `SET NX` with a 24 h expiry, after the
 *    signature check, and is applied;
 *  - the same `svix-id` again answers 200 and applies nothing;
 *  - a bad signature takes no key;
 *  - an event that fails gives the key back, so Clerk's retry is applied.
 *
 * Redis and the team's handling of the event are mocked; the signature is
 * made at run time with an obviously fake secret.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { Webhook } from "svix";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { applyMock, redis } = vi.hoisted(() => {
  const keys = new Map<string, { value: string; ttl: number }>();
  return {
    applyMock: vi.fn(),
    redis: {
      keys,
      set: vi.fn(async (key: string, value: string, _ex: string, ttl: number, nx: string) => {
        if (nx === "NX" && keys.has(key)) return null;
        keys.set(key, { value, ttl });
        return "OK";
      }),
      del: vi.fn(async (key: string) => (keys.delete(key) ? 1 : 0)),
    },
  };
});

vi.mock("@/lib/redis.js", () => ({ getRedis: () => redis }));
vi.mock("@/modules/team/clerk-sync.js", () => ({
  applyClerkUserEvent: (...args: unknown[]) => applyMock(...args),
}));

import { __resetEnvCacheForTests } from "@/config/env.js";
import { authRoutes } from "@/modules/auth/routes.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";
import staffAuth from "@/plugins/staff-auth.js";

const SECRET = `whsec_${Buffer.from("test-webhook-secret-not-a-real-one-00").toString("base64")}`;

let app: FastifyInstance | null = null;

async function build(): Promise<FastifyInstance> {
  app = Fastify({ logger: false });
  await app.register(errorHandlerPlugin);
  await app.register(staffAuth);
  await app.register(authRoutes);
  await app.ready();
  return app;
}

function deliver(svixId: string, signature?: string) {
  const payload = JSON.stringify({ type: "user.updated", data: { id: "user_test_1" } });
  const timestamp = new Date();
  return app!.inject({
    method: "POST",
    url: "/api/v1/webhooks/clerk",
    headers: {
      "content-type": "application/json",
      "svix-id": svixId,
      "svix-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
      "svix-signature": signature ?? new Webhook(SECRET).sign(svixId, timestamp, payload),
    },
    payload,
  });
}

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "postgresql://localhost/db");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("CLERK_WEBHOOK_SECRET", SECRET);
  __resetEnvCacheForTests();
  redis.keys.clear();
  redis.set.mockClear();
  redis.del.mockClear();
  applyMock.mockReset();
  applyMock.mockResolvedValue("updated");
  await build();
});

afterEach(async () => {
  await app?.close();
  app = null;
  vi.unstubAllEnvs();
  __resetEnvCacheForTests();
});

describe("the Clerk webhook's de-duplication", () => {
  it("applies the first delivery and drops the same svix-id again with a 200", async () => {
    const first = await deliver("msg_test_1");
    expect(first.statusCode, first.body).toBe(200);
    expect(applyMock).toHaveBeenCalledOnce();
    expect(redis.set).toHaveBeenCalledWith(
      "clerk:webhook:svix:msg_test_1",
      "1",
      "EX",
      86_400,
      "NX",
    );

    const again = await deliver("msg_test_1");
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json()).toEqual({ ok: true });
    expect(applyMock).toHaveBeenCalledOnce();

    const other = await deliver("msg_test_2");
    expect(other.statusCode).toBe(200);
    expect(applyMock).toHaveBeenCalledTimes(2);
  });

  it("a bad signature is refused before any key is taken", async () => {
    const res = await deliver("msg_test_bad", "v1,bm90LWEtc2lnbmF0dXJl");
    expect(res.statusCode).toBe(400);
    expect(redis.set).not.toHaveBeenCalled();
    expect(applyMock).not.toHaveBeenCalled();
  });

  it("an event that fails gives the key back, so the retry is applied", async () => {
    applyMock.mockRejectedValueOnce(new Error("database down"));
    const failed = await deliver("msg_test_retry");
    expect(failed.statusCode).toBe(500);
    expect(redis.del).toHaveBeenCalledWith("clerk:webhook:svix:msg_test_retry");

    const retry = await deliver("msg_test_retry");
    expect(retry.statusCode, retry.body).toBe(200);
    expect(applyMock).toHaveBeenCalledTimes(2);
  });
});
