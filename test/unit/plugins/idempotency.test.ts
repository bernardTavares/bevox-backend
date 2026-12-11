import { describe, it, expect, vi } from "vitest";
import Fastify from "fastify";
import idempotency from "@/plugins/idempotency.js";

/**
 * In-memory Redis stub — only the surface idempotency.ts touches:
 * get / set (with EX). No live Redis required for the unit test.
 */
function makeFakeRedis() {
  const store = new Map<string, string>();
  return {
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
      return "OK";
    }),
  };
}

describe("idempotency plugin (ADR-015)", () => {
  it("replays cached response on a second identical POST WITHOUT re-running the handler", async () => {
    const app = Fastify();
    const fakeRedis = makeFakeRedis();
    // App-level decorator override seam honored by the plugin for tests.
    app.decorate("__idempotencyRedis", fakeRedis);
    await app.register(idempotency);

    const handler = vi.fn(async () => ({ value: Math.random() }));
    app.post("/api/v1/m", { preHandler: [app.requireIdempotency()] }, handler);

    const headers = { "idempotency-key": "key-abc-123" };

    const first = await app.inject({
      method: "POST",
      url: "/api/v1/m",
      headers,
      payload: { a: 1 },
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json();

    const second = await app.inject({
      method: "POST",
      url: "/api/v1/m",
      headers,
      payload: { a: 1 },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(firstBody);

    // Handler ran exactly once — second request was served from cache.
    expect(handler).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("runs the handler when no Idempotency-Key cache hit exists", async () => {
    const app = Fastify();
    const fakeRedis = makeFakeRedis();
    app.decorate("__idempotencyRedis", fakeRedis);
    await app.register(idempotency);

    const handler = vi.fn(async () => ({ ok: true }));
    app.post("/api/v1/m", { preHandler: [app.requireIdempotency()] }, handler);

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/m",
      headers: { "idempotency-key": "fresh-key" },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    // SET idempotency:{key} ... EX 86400 was issued.
    expect(fakeRedis.set).toHaveBeenCalled();
    const setCall = fakeRedis.set.mock.calls[0];
    // The record's key holds the caller's key and a digest of the request it belongs to.
    expect(setCall?.[0]).toMatch(/^idempotency:[0-9a-f]{64}:fresh-key$/);
    expect(setCall).toContain(86400);
    await app.close();
  });

  // A caller chooses its own key. Two callers who choose the same one must
  // never get each other's answer, nor have their own request skipped.
  describe("a key belongs to one request", () => {
    async function build() {
      const app = Fastify();
      app.decorate("__idempotencyRedis", makeFakeRedis());
      await app.register(idempotency);
      const handler = vi.fn(async (req: { params: unknown; method: string }) => ({
        params: req.params,
        method: req.method,
        value: Math.random(),
      }));
      // Stands for the scope guard, which sets the organization before this one runs.
      const scope = async (req: { params: unknown; organizationId?: string }) => {
        req.organizationId = (req.params as { organization_id: string }).organization_id;
      };
      const guards = { preHandler: [scope, app.requireIdempotency()] };
      app.post("/api/v1/organizations/:organization_id/things", guards, handler);
      app.patch("/api/v1/organizations/:organization_id/things", guards, handler);
      app.post("/api/v1/organizations/:organization_id/others", guards, handler);
      return { app, handler };
    }
    const headers = { "idempotency-key": "same-key-for-everyone" };
    const ORG_A = "018f0000-0000-7000-8000-0000000000a1";
    const ORG_B = "018f0000-0000-7000-8000-0000000000b1";

    it("is not replayed to another organization", async () => {
      const { app, handler } = await build();
      const a = await app.inject({
        method: "POST",
        url: `/api/v1/organizations/${ORG_A}/things`,
        headers,
        payload: {},
      });
      const b = await app.inject({
        method: "POST",
        url: `/api/v1/organizations/${ORG_B}/things`,
        headers,
        payload: {},
      });
      expect(handler).toHaveBeenCalledTimes(2);
      expect(b.headers["idempotent-replay"]).toBeUndefined();
      expect(b.json().params).toEqual({ organization_id: ORG_B });
      expect(b.json().value).not.toBe(a.json().value);

      // The same organization, the same request: replayed, as always.
      const again = await app.inject({
        method: "POST",
        url: `/api/v1/organizations/${ORG_A}/things`,
        headers,
        payload: {},
      });
      expect(handler).toHaveBeenCalledTimes(2);
      expect(again.headers["idempotent-replay"]).toBe("true");
      expect(again.json()).toEqual(a.json());
      await app.close();
    });

    it("is not replayed to another path or another method of the same organization", async () => {
      const { app, handler } = await build();
      const base = `/api/v1/organizations/${ORG_A}`;
      await app.inject({ method: "POST", url: `${base}/things`, headers, payload: {} });
      const otherPath = await app.inject({
        method: "POST",
        url: `${base}/others`,
        headers,
        payload: {},
      });
      const otherMethod = await app.inject({
        method: "PATCH",
        url: `${base}/things`,
        headers,
        payload: {},
      });
      expect(handler).toHaveBeenCalledTimes(3);
      expect(otherPath.headers["idempotent-replay"]).toBeUndefined();
      expect(otherMethod.headers["idempotent-replay"]).toBeUndefined();
      expect(otherMethod.json().method).toBe("PATCH");
      await app.close();
    });

    it("ignores the query string: the same request with another query is the same request", async () => {
      const { app, handler } = await build();
      const base = `/api/v1/organizations/${ORG_A}/things`;
      await app.inject({ method: "POST", url: base, headers, payload: {} });
      const again = await app.inject({
        method: "POST",
        url: `${base}?retry=1`,
        headers,
        payload: {},
      });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(again.headers["idempotent-replay"]).toBe("true");
      await app.close();
    });
  });
});
